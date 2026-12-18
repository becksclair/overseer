import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sessionPlanConflictResultSchema,
  sessionPlanControlMessageSchema,
  type SessionPlan,
  type SessionPlanItem,
} from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import {
  createSessionPlanToolBinding,
  SESSION_PLAN_READ_TOOL_NAME,
  SESSION_PLAN_UPDATE_TOOL_NAME,
  SessionPlanStore,
} from "./session-plan-store.ts";
import { createControlService } from "./service.ts";

const tempDirectories: string[] = [];
afterEach(() => {
  for (const directory of tempDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const item = (id: string, text: string, status: SessionPlanItem["status"] = "pending") => ({
  id,
  text,
  status,
});

function createStore(path = ":memory:") {
  const database = new Database(path);
  const store = new SessionPlanStore(database);
  return { database, store };
}

describe("SessionPlanStore", () => {
  test("migrates the strict WITHOUT ROWID table and returns an empty revision-0 default", () => {
    const { database, store } = createStore();
    const schema = database
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'session_plans'",
      )
      .get();
    expect(schema?.sql).toContain("STRICT, WITHOUT ROWID");
    expect(schema?.sql).toContain("PRIMARY KEY (voice_session_id, thread_generation)");
    expect(store.getPlan("session-1", 1)).toEqual({
      sessionId: "session-1",
      threadGeneration: 1,
      revision: 0,
      items: [],
      updatedAt: "",
      updatedBy: "user",
    });
    database.close();
  });

  test("replaces atomically, persists across reopen, and isolates thread generations", () => {
    const directory = mkdtempSync(join(tmpdir(), "session-plan-store-"));
    tempDirectories.push(directory);
    const path = join(directory, "plans.sqlite");
    const { database, store } = createStore(path);
    const first = store.replacePlan({
      voiceSessionId: "session-1",
      threadGeneration: 1,
      expectedRevision: 0,
      title: "Launch",
      items: [item("a", "Draft")],
      updatedBy: "user",
      now: "2026-01-01T00:00:00.000Z",
    });
    expect(first).toEqual({
      ok: true,
      plan: {
        sessionId: "session-1",
        threadGeneration: 1,
        revision: 1,
        title: "Launch",
        items: [item("a", "Draft")],
        updatedAt: "2026-01-01T00:00:00.000Z",
        updatedBy: "user",
      },
    });
    expect(store.getPlan("session-1", 2).revision).toBe(0);
    expect(store.getPlan("session-1", 2).items).toEqual([]);
    database.close();

    const reopened = createStore(path);
    if (!first.ok) throw new Error("unexpected conflict");
    expect(reopened.store.getPlan("session-1", 1)).toEqual(first.plan);
    reopened.database.close();
  });

  test("stale expectedRevision returns the current plan without modifying the database", () => {
    const { database, store } = createStore();
    const changes: SessionPlan[] = [];
    const stop = store.onChanged((plan) => changes.push(plan));
    const initial = store.replacePlan({
      voiceSessionId: "session-1",
      threadGeneration: 1,
      expectedRevision: 0,
      title: "Plan",
      items: [item("a", "One")],
      updatedBy: "user",
    });
    expect(initial.ok).toBe(true);
    const current = store.getPlan("session-1", 1);
    const stale = store.replacePlan({
      voiceSessionId: "session-1",
      threadGeneration: 1,
      expectedRevision: 0,
      title: "Overwrite",
      items: [item("x", "Wrong")],
      updatedBy: "kate",
    });
    expect(sessionPlanConflictResultSchema.parse(stale)).toEqual({
      ok: false,
      conflict: true,
      current,
    });
    expect(store.getPlan("session-1", 1)).toEqual(current);
    expect(changes).toHaveLength(1);
    stop();
    database.close();
  });

  test("patchItem toggles, edits, and deletes one item only at the expected revision", () => {
    const { database, store } = createStore();
    store.replacePlan({
      voiceSessionId: "session-1",
      threadGeneration: 1,
      expectedRevision: 0,
      title: "Plan",
      items: [item("a", "One"), item("b", "Two")],
      updatedBy: "user",
    });
    const toggled = store.patchItem({
      voiceSessionId: "session-1",
      threadGeneration: 1,
      expectedRevision: 1,
      itemId: "a",
      patch: { status: "done", notes: "checked" },
      updatedBy: "user",
    });
    expect(toggled.ok).toBe(true);
    if (!toggled.ok) throw new Error("unexpected conflict");
    expect(toggled.plan.revision).toBe(2);
    expect(toggled.plan.items[0]).toEqual({
      id: "a",
      text: "One",
      status: "done",
      notes: "checked",
    });

    const stalePatch = store.patchItem({
      voiceSessionId: "session-1",
      threadGeneration: 1,
      expectedRevision: 1,
      itemId: "b",
      patch: { delete: true },
      updatedBy: "kate",
    });
    expect(stalePatch).toEqual({
      ok: false,
      conflict: true,
      current: toggled.plan,
    });
    expect(store.getPlan("session-1", 1)).toEqual(toggled.plan);

    const edited = store.patchItem({
      voiceSessionId: "session-1",
      threadGeneration: 1,
      expectedRevision: 2,
      itemId: "b",
      patch: { text: "Renamed" },
      updatedBy: "user",
    });
    expect(edited.ok).toBe(true);
    if (!edited.ok) throw new Error("unexpected conflict");
    expect(edited.plan.revision).toBe(3);
    expect(edited.plan.items[1]?.text).toBe("Renamed");

    const removed = store.patchItem({
      voiceSessionId: "session-1",
      threadGeneration: 1,
      expectedRevision: 3,
      itemId: "a",
      patch: { delete: true },
      updatedBy: "user",
    });
    expect(removed.ok).toBe(true);
    if (!removed.ok) throw new Error("unexpected conflict");
    expect(removed.plan.revision).toBe(4);
    expect(removed.plan.items.map((entry) => entry.id)).toEqual(["b"]);

    const missing = store.patchItem({
      voiceSessionId: "session-1",
      threadGeneration: 1,
      expectedRevision: 4,
      itemId: "missing",
      patch: { status: "done" },
      updatedBy: "user",
    });
    expect(missing).toEqual({
      ok: false,
      conflict: false,
      notFound: true,
      current: removed.plan,
    });
    database.close();
  });

  test("applyOps combines add/update/remove in one transaction and rejects stale or duplicate writes", () => {
    const { database, store } = createStore();
    store.replacePlan({
      voiceSessionId: "session-1",
      threadGeneration: 1,
      expectedRevision: 0,
      items: [item("a", "One")],
      updatedBy: "user",
    });
    const result = store.applyOps({
      voiceSessionId: "session-1",
      threadGeneration: 1,
      expectedRevision: 1,
      title: "Updated",
      ops: [
        { op: "add", id: "b", text: "Two" },
        { op: "update", id: "a", status: "done" },
        { op: "add", text: "Three without id" },
      ],
      updatedBy: "kate",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unexpected conflict");
    expect(result.plan.revision).toBe(2);
    expect(result.plan.title).toBe("Updated");
    expect(result.plan.updatedBy).toBe("kate");
    expect(result.plan.items.map((entry) => entry.text)).toEqual([
      "One",
      "Two",
      "Three without id",
    ]);
    expect(result.plan.items[0]?.status).toBe("done");
    expect(result.plan.items[2]?.id).toMatch(/^item_/);

    const stale = store.applyOps({
      voiceSessionId: "session-1",
      threadGeneration: 1,
      expectedRevision: 1,
      ops: [{ op: "remove", id: "a" }],
      updatedBy: "kate",
    });
    expect(stale).toEqual({ ok: false, conflict: true, current: result.plan });

    expect(() =>
      store.applyOps({
        voiceSessionId: "session-1",
        threadGeneration: 1,
        expectedRevision: 2,
        ops: [
          { op: "remove", id: "a" },
          { op: "add", id: "b", text: "Duplicate" },
        ],
        updatedBy: "kate",
      }),
    ).toThrow("already exists");
    // The failed transaction must not have removed item a or advanced the revision.
    expect(store.getPlan("session-1", 1)).toEqual(result.plan);
    database.close();
  });

  test("HistoryDeleteSession and HistoryDeleteAll purge session_plans rows", () => {
    const ledger = new Ledger(":memory:");
    try {
      const store = new SessionPlanStore(ledger.database);
      ledger.beginConnection("session-1", "openai", "desktop");
      ledger.beginConnection("session-2", "openai", "desktop");
      store.replacePlan({
        voiceSessionId: "session-1",
        threadGeneration: 1,
        expectedRevision: 0,
        title: "Secret checklist",
        items: [item("a", "Private step")],
        updatedBy: "user",
      });
      store.replacePlan({
        voiceSessionId: "session-2",
        threadGeneration: 1,
        expectedRevision: 0,
        title: "Keep me",
        items: [item("b", "Other session step")],
        updatedBy: "user",
      });

      const previewOne = ledger.createDeletionPreview("desktop", {
        scope: { kind: "session", sessionId: "session-1" },
      });
      const preparedOne = ledger.prepareDeletion(
        {
          protocolVersion: 1,
          commandId: "del-session-1",
          eventId: "evt-del-session-1",
          sessionId: "session-1",
          provider: "openai",
          connectionEpoch: 1,
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: "2026-01-01T00:00:00.000Z",
          type: "HistoryDeleteSession",
          payload: {
            targetSessionId: "session-1",
            confirmationToken: previewOne.confirmationToken,
          },
        },
        "desktop",
      );
      ledger.finalizeDeletion(preparedOne.operation.deletionOperationId);

      expect(store.getPlan("session-1", 1).revision).toBe(0);
      expect(store.getPlan("session-1", 1).items).toEqual([]);
      expect(store.getPlan("session-2", 1).items).toHaveLength(1);

      const previewAll = ledger.createDeletionPreview("desktop", { scope: { kind: "all" } });
      const preparedAll = ledger.prepareDeletion(
        {
          protocolVersion: 1,
          commandId: "del-all",
          eventId: "evt-del-all",
          sessionId: "session-2",
          provider: "openai",
          connectionEpoch: 1,
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: "2026-01-01T00:00:01.000Z",
          type: "HistoryDeleteAll",
          payload: { confirmationToken: previewAll.confirmationToken },
        },
        "desktop",
      );
      ledger.finalizeDeletion(preparedAll.operation.deletionOperationId);

      expect(
        ledger.database
          .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM session_plans")
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      ledger.close();
    }
  });
});

describe("createSessionPlanToolBinding", () => {
  const call = { toolCallId: "call-1" };

  test("reads the current plan and updates it with expectedRevision and conflict reporting", async () => {
    const { database, store } = createStore();
    const binding = createSessionPlanToolBinding({
      store,
      voiceSessionId: "session-1",
      threadGeneration: 2,
      updatedBy: "kate",
    });
    expect(binding.tools.map((tool) => tool.name)).toEqual([
      SESSION_PLAN_READ_TOOL_NAME,
      SESSION_PLAN_UPDATE_TOOL_NAME,
    ]);
    expect(binding.tools.every((tool) => tool.validateRawArguments === true)).toBe(true);

    const read = await binding.invoke(SESSION_PLAN_READ_TOOL_NAME, {}, call);
    expect(read).toEqual({
      kind: "untrusted",
      source: "session-plan",
      data: {
        ok: true,
        plan: store.getPlan("session-1", 2),
      },
    });

    const replace = await binding.invoke(
      SESSION_PLAN_UPDATE_TOOL_NAME,
      {
        expectedRevision: 0,
        title: "Kate's plan",
        items: [item("a", "Do work")],
      },
      call,
    );
    expect(replace).toMatchObject({ kind: "untrusted", source: "session-plan" });
    const replaced = (replace as { data: { ok: true; plan: SessionPlan } }).data;
    expect(replaced.ok).toBe(true);
    expect(replaced.plan.revision).toBe(1);
    expect(replaced.plan.updatedBy).toBe("kate");

    const ops = await binding.invoke(
      SESSION_PLAN_UPDATE_TOOL_NAME,
      {
        expectedRevision: 1,
        ops: [
          { op: "update", id: "a", status: "done" },
          { op: "add", id: "b", text: "Follow-up" },
        ],
      },
      call,
    );
    const afterOps = (ops as { data: { ok: true; plan: SessionPlan } }).data;
    expect(afterOps.ok).toBe(true);
    expect(afterOps.plan.revision).toBe(2);
    expect(afterOps.plan.title).toBe("Kate's plan");
    expect(afterOps.plan.items).toEqual([
      { id: "a", text: "Do work", status: "done" },
      { id: "b", text: "Follow-up", status: "pending" },
    ]);

    const conflict = await binding.invoke(
      SESSION_PLAN_UPDATE_TOOL_NAME,
      { expectedRevision: 1, ops: [{ op: "remove", id: "a" }] },
      call,
    );
    expect((conflict as { data: unknown }).data).toEqual({
      ok: false,
      conflict: true,
      current: afterOps.plan,
    });
    expect(store.getPlan("session-1", 2)).toEqual(afterOps.plan);

    const invalid = await binding.invoke(
      SESSION_PLAN_UPDATE_TOOL_NAME,
      { expectedRevision: 2 },
      call,
    );
    expect(invalid).toMatchObject({ kind: "denied" });
    database.close();
  });

  test("denies calls once the binding is no longer current and supports read-only replay", async () => {
    const { database, store } = createStore();
    let active = true;
    const binding = createSessionPlanToolBinding({
      store,
      voiceSessionId: "session-1",
      threadGeneration: 1,
      isCurrent: () => active,
    });
    active = false;
    expect(await binding.invoke(SESSION_PLAN_READ_TOOL_NAME, {}, call)).toEqual({
      kind: "denied",
      reason: "Session plan tool binding is no longer active.",
    });

    const replay = createSessionPlanToolBinding({
      store,
      voiceSessionId: "session-1",
      threadGeneration: 1,
      allowUpdates: false,
    });
    expect(replay.tools.map((tool) => tool.name)).toEqual([SESSION_PLAN_READ_TOOL_NAME]);
    expect(
      await replay.invoke(SESSION_PLAN_UPDATE_TOOL_NAME, { expectedRevision: 0, items: [] }, call),
    ).toEqual({
      kind: "denied",
      reason: "Plan updates cannot be replayed in read-only mode.",
    });
    database.close();
  });
});

describe("session plan HTTP and WebSocket wiring", () => {
  test("GET/PUT/PATCH enforce revisions and broadcast session.plan frames", async () => {
    const ledger = new Ledger(":memory:");
    const service = createControlService({
      port: 0,
      hostname: "127.0.0.1",
      ledger,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin-token" ? { kind: "admin" } : false,
    });
    const headers = {
      authorization: "Bearer admin-token",
      "content-type": "application/json",
    };
    const baseUrl = `http://127.0.0.1:${service.port}`;
    const ws = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: { authorization: "Bearer admin-token" },
    } as unknown as string[]);
    const plans: SessionPlan[] = [];
    let sessionReady = false;
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (message.type === "session") sessionReady = true;
      if (message.type === "session.plan") {
        plans.push(sessionPlanControlMessageSchema.parse(message).plan);
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WS failed")), { once: true });
    });
    ws.send(
      JSON.stringify({
        type: "start",
        sessionId: "session-1",
        provider: "openai",
        owner: "desktop",
      }),
    );
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (sessionReady) break;
      await Bun.sleep(10);
    }
    expect(sessionReady).toBe(true);

    try {
      const empty = await fetch(`${baseUrl}/v1/sessions/session-1/plan`, { headers });
      expect(empty.status).toBe(200);
      expect(await empty.json()).toMatchObject({
        ok: true,
        plan: { sessionId: "session-1", revision: 0, items: [] },
      });

      const put = await fetch(`${baseUrl}/v1/sessions/session-1/plan`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          expectedRevision: 0,
          title: "Trip",
          items: [item("a", "Book train")],
        }),
      });
      expect(put.status).toBe(200);
      expect(await put.json()).toMatchObject({
        ok: true,
        plan: { revision: 1, title: "Trip", updatedBy: "user" },
      });

      const conflict = await fetch(`${baseUrl}/v1/sessions/session-1/plan`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ expectedRevision: 0, items: [] }),
      });
      expect(conflict.status).toBe(409);
      expect(sessionPlanConflictResultSchema.parse(await conflict.json())).toMatchObject({
        ok: false,
        conflict: true,
        current: { revision: 1, title: "Trip" },
      });

      const patch = await fetch(`${baseUrl}/v1/sessions/session-1/plan/items/a`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ expectedRevision: 1, status: "done" }),
      });
      expect(patch.status).toBe(200);
      expect(await patch.json()).toMatchObject({
        ok: true,
        plan: {
          revision: 2,
          items: [{ id: "a", text: "Book train", status: "done" }],
        },
      });

      const stalePatch = await fetch(`${baseUrl}/v1/sessions/session-1/plan/items/a`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ expectedRevision: 1, delete: true }),
      });
      expect(stalePatch.status).toBe(409);
      expect(sessionPlanConflictResultSchema.parse(await stalePatch.json())).toMatchObject({
        ok: false,
        conflict: true,
        current: { revision: 2 },
      });

      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (plans.length >= 2) break;
        await Bun.sleep(10);
      }
      expect(plans.map((plan) => plan.revision)).toEqual([1, 2]);

      const missingItem = await fetch(`${baseUrl}/v1/sessions/session-1/plan/items/missing-id`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ expectedRevision: 2, status: "done" }),
      });
      expect(missingItem.status).toBe(404);
      expect(await missingItem.json()).toMatchObject({
        ok: false,
        conflict: false,
        notFound: true,
        current: { revision: 2 },
      });

      const unsupportedMethod = await fetch(`${baseUrl}/v1/sessions/session-1/plan`, {
        method: "DELETE",
        headers,
      });
      expect(unsupportedMethod.status).toBe(405);

      const unknownSession = await fetch(`${baseUrl}/v1/sessions/unknown-session/plan`, {
        headers,
      });
      expect(unknownSession.status).toBe(403);
    } finally {
      ws.close();
      await service.close();
      ledger.close();
    }
  });
});
