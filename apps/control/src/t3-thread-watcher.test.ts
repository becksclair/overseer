import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWatchTriage } from "@overseer/provider-openai";
import type { T3MovedTo, T3ReadOnlyInspector } from "@overseer/t3-operator";
import { Ledger } from "./ledger.ts";
import { T3ThreadWatcher, type T3WatchEvent } from "./t3-thread-watcher.ts";
import { WatchRuleStore } from "./watch-rule-store.ts";
import { WatchRulesBroker } from "./watch-rules.ts";

function approvalInspector(): T3ReadOnlyInspector {
  return {
    listThreads: async () => ({ threads: [] }),
    readThreadActivity: async (threadId) => ({
      thread: {
        threadId,
        title: "Test",
        status: "running",
        latestRunId: "run",
        pendingRequestCount: 1,
      },
      items: [{ type: "approval_request", itemId: "approval", status: "in_progress" }],
    }),
    listPendingQuestions: async () => ({ requestIds: [] }),
    readPendingQuestion: async () => ({}),
  };
}

const listed = (itemId: string): [string, string] => [itemId, "in_progress"];

function watchLedger() {
  const dir = mkdtempSync(join(tmpdir(), "watch-poll-"));
  const path = join(dir, "ledger.sqlite");
  const ledger = new Ledger(path);
  const peer = new Database(path);
  ledger.database.exec("PRAGMA busy_timeout=0");
  return {
    ledger,
    peer,
    [Symbol.dispose]() {
      peer.close();
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("T3 watch delivery under SQLite contention", () => {
  test("one-off completion and persistent approval survive a busy ledger without a second emission", async () => {
    using db = watchLedger();
    const { ledger, peer } = db;
    let requests = 0;
    const delivered: string[] = [];
    const errors: unknown[] = [];
    const broker = new WatchRulesBroker({
      store: new WatchRuleStore(ledger.database),
      triageAmbiguous: createWatchTriage({
        apiKey: "synthetic",
        fetch: Object.assign(
          async () => {
            requests++;
            return Response.error();
          },
          { preconnect() {} },
        ),
      }),
      deliverNudge: () => false,
      onDeliver: (event) => delivered.push(event.eventId),
    });
    broker.addRule({ name: "Updates", source: "t3", kinds: ["completed"], action: "badge" });
    let status = "running";
    const inspector = approvalInspector();
    const watcher = new T3ThreadWatcher({
      inspector: {
        ...inspector,
        readThreadActivity: async (threadId, limit) =>
          threadId === "approval"
            ? inspector.readThreadActivity(threadId, limit)
            : { thread: { threadId, title: "Test", status, latestRunId: "run" }, items: [] },
      },
      onEvent: (event) => broker.ingest({ ...event, source: "t3" }),
      onError: (error) => errors.push(error),
    });
    watcher.watch("terminal");
    await watcher.pollOnce();
    watcher.watch("approval");
    status = "completed";
    peer.exec("BEGIN IMMEDIATE");
    const first = await watcher.pollOnce();
    expect(first.map((event) => event.kind)).toEqual(["completed", "waiting_approval"]);
    expect(errors).toMatchObject([{ code: "SQLITE_BUSY" }, { code: "SQLITE_BUSY" }]);
    expect(delivered).toEqual([]);
    expect(broker.unreadBadges()).toEqual([]);
    peer.exec("ROLLBACK");
    watcher.watch("approval", "Changed label");
    expect(await watcher.pollOnce()).toEqual([]);
    expect(await watcher.pollOnce()).toEqual([]);
    expect(watcher.recentEvents()).toEqual(first);
    expect(delivered).toEqual(first.map((event) => event.eventId));
    const unread = broker.unreadBadges();
    expect(unread.map((event) => event.delivery)).toEqual(["badge", "nudge"]);
    for (const [i, event] of first.entries()) {
      expect(unread[i]).toMatchObject({
        eventId: event.eventId,
        observedAt: event.observedAt,
        title: event.title,
        summary: event.summary,
      });
    }
    expect(requests).toBe(0);
    expect(ledger.database.query("SELECT COUNT(*) AS n FROM watch_events").get()).toEqual({ n: 2 });
  });

  test("a retry belongs only to the original subscription and stops after the next poll", async () => {
    using db = watchLedger();
    const { ledger, peer } = db;
    peer.exec("BEGIN IMMEDIATE");
    const attempts: string[] = [];
    const errors: unknown[] = [];
    const watcher = new T3ThreadWatcher({
      inspector: approvalInspector(),
      onEvent: async ({ threadId }) => {
        attempts.push(threadId);
        if (threadId === "other") throw new Error("unrelated");
        ledger.database.exec("BEGIN IMMEDIATE; ROLLBACK");
      },
      onError: (error) => errors.push(error),
    });
    for (const id of ["removed", "replaced", "exhausted", "other"]) watcher.watch(id);
    await watcher.pollOnce();
    watcher.unwatch("removed");
    watcher.unwatch("replaced");
    watcher.watch("replaced");
    await watcher.pollOnce();
    expect(errors).toHaveLength(5);
    expect(errors.at(-1)).toMatchObject({ message: "T3 watch event retry exhausted" });
    watcher.watch("stopped");
    await watcher.pollOnce();
    watcher.stop();
    peer.exec("ROLLBACK");
    await watcher.pollOnce();
    expect(attempts).toEqual(["removed", "replaced", "exhausted", "other", "exhausted", "stopped"]);
  });

  test("caps pending retries and ignores contention reported after replacement", async () => {
    using db = watchLedger();
    db.peer.exec("BEGIN IMMEDIATE");
    const errors: unknown[] = [];
    const attempts: string[] = [];
    const watcher = new T3ThreadWatcher({
      inspector: approvalInspector(),
      maxEvents: 10,
      onEvent: async ({ threadId }) => {
        attempts.push(threadId);
        if (threadId === "late") {
          watcher.unwatch(threadId);
          watcher.watch(threadId);
        }
        db.ledger.database.exec("BEGIN IMMEDIATE; ROLLBACK");
      },
      onError: (error) => errors.push(error),
    });
    watcher.watch("late");
    for (let i = 0; i < 11; i++) watcher.watch(String(i));
    await watcher.pollOnce();
    expect(errors).toHaveLength(11);
    expect(errors.at(-1)).toMatchObject({ message: "T3 watch event retry queue full" });
    db.peer.exec("ROLLBACK");
    attempts.length = 0;
    await watcher.pollOnce();
    expect(attempts).toEqual(Array.from({ length: 10 }, (_, i) => String(i)));
  });
});

describe("T3ThreadWatcher (Phase 2)", () => {
  test("detects blocked approvals (via pendingRequestCount + approval_request), questions, and completion once without duplicates", async () => {
    let phase: "running" | "approval" | "question" | "completed" = "running";
    const inspector: T3ReadOnlyInspector = {
      listThreads: async () => ({
        threads: [
          {
            threadId: "t-brave",
            title: "brave-core fix",
            status: phase === "completed" ? "completed" : "running",
            latestRunId: "run-1",
            pendingRequestCount: phase === "approval" || phase === "question" ? 1 : 0,
          },
          {
            threadId: "t-old",
            title: "archived work",
            status: "completed",
            archived: true,
          },
          {
            threadId: "t-moved",
            title: "moved work",
            status: "running",
            movedTo: { environmentId: "asgard", label: "Asgard", threadId: "t-continued" },
          },
        ],
      }),
      readThreadActivity: async (threadId) => ({
        thread: {
          threadId,
          title: "brave-core fix",
          status: phase === "completed" ? "completed" : "running",
          latestRunId: "run-1",
          pendingRequestCount: phase === "approval" || phase === "question" ? 1 : 0,
        },
        items:
          phase === "approval"
            ? [
                {
                  itemId: "a1",
                  type: "approval_request",
                  status: "in_progress",
                  title: "Run git push",
                },
              ]
            : [],
      }),
      listPendingQuestions: async () => ({
        requestIds: phase === "question" ? ["q-1"] : [],
      }),
      readPendingQuestion: async () => ({ prompt: "Should we keep the legacy fallback?" }),
    };

    const emitted: T3WatchEvent[] = [];
    const watcher = new T3ThreadWatcher({
      inspector,
      onEvent: (ev) => emitted.push(ev),
    });

    const available = await watcher.listAvailableThreads();
    expect(available.map((t) => t.threadId)).toEqual(["t-brave"]);

    watcher.watch("t-brave", "brave-core PR");
    expect(await watcher.pollOnce()).toEqual([]);

    // Blocked on permission approval (t3_pending_request returns empty, approval_request present).
    phase = "approval";
    const approvalEvents = await watcher.pollOnce();
    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]?.kind).toBe("waiting_approval");
    expect(approvalEvents[0]?.summary).toContain("permission approval in T3 Code");
    // Second poll deduplicates.
    expect(await watcher.pollOnce()).toEqual([]);

    // Blocked on structured question.
    phase = "question";
    const questionEvents = await watcher.pollOnce();
    expect(questionEvents).toHaveLength(1);
    expect(questionEvents[0]?.kind).toBe("waiting_question");
    expect(questionEvents[0]?.summary).toContain("legacy fallback");

    // Transitions to completed.
    phase = "completed";
    const doneEvents = await watcher.pollOnce();
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]?.kind).toBe("completed");
    expect(emitted.map((e) => e.kind)).toEqual([
      "waiting_approval",
      "waiting_question",
      "completed",
    ]);
  });

  describe("which approval a thread waits for", () => {
    type Look = { pending: number; items?: [itemId: string, status: string][] };

    /** How many approvals are reported at each look, five seconds apart. */
    async function reportedAt(looks: Look[]) {
      let look = looks[0]!;
      let now = 0;
      const ids: string[] = [];
      const watcher = new T3ThreadWatcher({
        now: () => now,
        onEvent: ({ eventId }) => ids.push(eventId),
        inspector: {
          ...approvalInspector(),
          readThreadActivity: async (threadId) => ({
            thread: {
              threadId,
              title: "Test",
              status: "running",
              latestRunId: "run",
              pendingRequestCount: look.pending,
            },
            items: (look.items ?? []).map(([itemId, status]) => ({
              itemId,
              status,
              type: "approval_request",
            })),
          }),
        },
      });
      watcher.watch("thread");
      const counts: number[] = [];
      for (look of looks) {
        counts.push((await watcher.pollOnce()).length);
        now += 5_000;
      }
      // The store of the events drops an ID that it has seen.
      expect(new Set(ids).size).toBe(ids.length);
      return counts;
    }

    test("one whose item is listed later is reported once", async () => {
      const one = { pending: 1, items: [listed("a")] };
      expect(await reportedAt([{ pending: 1 }, one, one])).toEqual([1, 0, 0]);
    });

    test("one whose item falls out of the recent items is reported once", async () => {
      expect(
        await reportedAt([{ pending: 1, items: [listed("a")] }, { pending: 1 }, { pending: 1 }]),
      ).toEqual([1, 0, 0]);
    });

    test("a second one without an item is reported too, after the first was answered", async () => {
      expect(await reportedAt([{ pending: 1 }, { pending: 0 }, { pending: 1 }])).toEqual([1, 0, 1]);
    });

    test("a second one is reported when it comes between two looks", async () => {
      const ended: Look["items"] = [["a", "completed"]];
      expect(
        await reportedAt([
          { pending: 1, items: [listed("a")] },
          { pending: 1, items: ended },
          { pending: 1, items: [...ended, listed("b")] },
          { pending: 1, items: [["b", "completed"], listed("c")] },
        ]),
      ).toEqual([1, 1, 0, 1]);
    });

    test("a second one is reported although the item of the first was out of sight", async () => {
      const first = { pending: 1, items: [listed("a")] };
      expect(
        await reportedAt([first, { pending: 1 }, { pending: 1, items: [["a", "completed"]] }]),
      ).toEqual([1, 0, 1]);
      expect(await reportedAt([{ pending: 1 }, { pending: 2, items: [listed("b")] }])).toEqual([
        1, 1,
      ]);
    });

    test("a second one that joins the first is reported, and the first not again", async () => {
      expect(
        await reportedAt([
          { pending: 1 },
          { pending: 1, items: [listed("a")] },
          { pending: 2, items: [listed("a"), listed("b")] },
          { pending: 1, items: [listed("a"), ["b", "completed"]] },
        ]),
      ).toEqual([1, 0, 1, 0]);
    });
  });

  test("a move right after a finished run still alerts, since nothing else will", async () => {
    let status = "running";
    let movedTo: T3MovedTo | undefined;
    const nudged: string[] = [];
    const broker = new WatchRulesBroker({
      triageAmbiguous: async () => "nudge",
      deliverNudge: (event) => nudged.push(event.kind) > 0,
      now: () => 0,
    });
    const watcher = new T3ThreadWatcher({
      inspector: {
        ...approvalInspector(),
        readThreadActivity: async (threadId) => ({
          thread: {
            threadId,
            title: "Test",
            status,
            latestRunId: "run",
            ...(movedTo && { movedTo }),
          },
          items: [],
        }),
      },
      onEvent: (event) => broker.ingest({ ...event, source: "t3" }),
    });
    // Delegated threads have long ids, and the broker shortens a subject to 200 characters.
    watcher.watch(`thread:delegated-task:${"x".repeat(200)}`);
    await watcher.pollOnce();
    // T3 moves a thread only once its run has ended.
    status = "completed";
    await watcher.pollOnce();
    movedTo = { environmentId: "asgard", label: "Asgard", threadId: "t-continued" };
    await watcher.pollOnce();
    expect(nudged).toEqual(["completed", "moved"]);
  });

  test("reports a move once and nothing from the copy it leaves behind", async () => {
    let moved = false;
    const watcher = new T3ThreadWatcher({
      inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => ({
          thread: {
            threadId,
            title: "moving thread",
            status: moved ? "completed" : "running",
            latestRunId: "run-1",
            pendingRequestCount: moved ? 1 : 0,
            ...(moved && {
              movedTo: { environmentId: "asgard", label: "Asgard", threadId: "t-continued" },
            }),
          },
          items: [],
        }),
        listPendingQuestions: async () => ({ requestIds: ["q-1"] }),
        readPendingQuestion: async () => ({ prompt: "Already answered elsewhere?" }),
      },
    });
    watcher.watch("t-moving");
    expect(await watcher.pollOnce()).toEqual([]);
    moved = true;
    expect(await watcher.pollOnce()).toMatchObject([
      { threadId: "t-moving", kind: "moved", summary: expect.stringContaining("Asgard") },
    ]);
    expect(await watcher.pollOnce()).toEqual([]);
  });

  test("waits for all live work to clear even when status and run ID stay idle", async () => {
    let state = {
      status: "running",
      activeRunId: "run-1" as string | null,
      pendingBackgroundTasks: [] as unknown[],
      blockedOnThreadWait: false,
    };
    const watcher = new T3ThreadWatcher({
      inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => ({
          thread: { threadId, title: "busy thread", latestRunId: "run-1", ...state },
          items: [],
        }),
        listPendingQuestions: async () => ({ requestIds: [] }),
        readPendingQuestion: async () => ({}),
      },
    });
    watcher.watch("t-busy");
    expect(await watcher.pollOnce()).toEqual([]);
    state = { ...state, status: "idle", pendingBackgroundTasks: [{}], blockedOnThreadWait: true };
    expect(await watcher.pollOnce()).toEqual([]);
    state = { ...state, activeRunId: null };
    expect(await watcher.pollOnce()).toEqual([]);
    state = { ...state, pendingBackgroundTasks: [] };
    expect(await watcher.pollOnce()).toEqual([]);
    state = { ...state, blockedOnThreadWait: false };
    expect((await watcher.pollOnce()).map((e) => e.kind)).toEqual(["completed"]);
    expect(await watcher.pollOnce()).toEqual([]);
  });

  test("uses the newest matching error in T3 activity", async () => {
    let status = "running";
    const watcher = new T3ThreadWatcher({
      inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => ({
          thread: { threadId, title: "failed thread", status, latestRunId: "run-2" },
          items: [
            { itemId: "new", type: "error", runId: "run-2", text: "Terminal failure" },
            { itemId: "old", type: "error", runId: "run-2", text: "Earlier retry" },
          ],
        }),
        listPendingQuestions: async () => ({ requestIds: [] }),
        readPendingQuestion: async () => ({}),
      },
    });
    watcher.watch("t-errors");
    expect(await watcher.pollOnce()).toEqual([]);
    status = "failed";
    expect((await watcher.pollOnce())[0]?.summary).toContain("Terminal failure");
  });

  test("reports each approval in a run and never mistakes a failed question lookup for one", async () => {
    let pendingRequestCount = 1;
    let items: Awaited<ReturnType<T3ReadOnlyInspector["readThreadActivity"]>>["items"] = [];
    let questionsFail = false;
    const errors: unknown[] = [];
    const watcher = new T3ThreadWatcher({
      inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => ({
          thread: {
            threadId,
            title: "t",
            status: "running",
            latestRunId: "run-1",
            pendingRequestCount,
          },
          items,
        }),
        listPendingQuestions: async () => {
          if (questionsFail) throw new Error("T3 unavailable");
          return { requestIds: [] };
        },
        readPendingQuestion: async () => ({}),
      },
      onError: (error) => errors.push(error),
    });
    watcher.watch("t-approvals");

    items = [{ itemId: "a1", type: "approval_request", status: "in_progress" }];
    expect((await watcher.pollOnce()).map((e) => e.kind)).toEqual(["waiting_approval"]);
    items = [{ itemId: "a2", type: "approval_request", status: "in_progress" }];
    expect((await watcher.pollOnce()).map((e) => e.kind)).toEqual(["waiting_approval"]);

    watcher.unwatch("t-approvals");
    watcher.watch("t-question");
    items = [];
    questionsFail = true;
    expect(await watcher.pollOnce()).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  test("detects runs finishing between idle polls and retries transient question detail failures without burning dedupe", async () => {
    let runId = "run-1";
    let pendingRequestCount = 0;
    let detailFails = true;
    const errors: unknown[] = [];
    const watcher = new T3ThreadWatcher({
      inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => ({
          thread: {
            threadId,
            title: "fast thread",
            status: "idle",
            latestRunId: runId,
            pendingRequestCount,
          },
          items: [],
        }),
        listPendingQuestions: async () => ({
          requestIds: pendingRequestCount > 0 ? ["q-retry"] : [],
        }),
        readPendingQuestion: async () => {
          if (detailFails) throw new Error("transient T3 timeout");
          return { prompt: "Deploy to staging?" };
        },
      },
      onError: (err) => errors.push(err),
    });

    watcher.watch("t-fast");
    // Baseline idle poll on run-1 emits nothing.
    expect(await watcher.pollOnce()).toEqual([]);

    // Run-2 starts and completes between two polls -> idle -> idle with new runId emits completed.
    runId = "run-2";
    const done = await watcher.pollOnce();
    expect(done.map((e) => e.kind)).toEqual(["completed"]);

    // Pending question whose detail lookup fails once must NOT burn dedupe; next poll emits prompt.
    pendingRequestCount = 1;
    expect(await watcher.pollOnce()).toEqual([]);
    expect(errors).toHaveLength(1);
    detailFails = false;
    const retried = await watcher.pollOnce();
    expect(retried).toHaveLength(1);
    expect(retried[0]?.kind).toBe("waiting_question");
    expect(retried[0]?.summary).toContain("Deploy to staging?");
  });

  test("cancels in-flight poll results after unwatch/stop, ignores terminal prior approvals, handles waiting->idle and rolled_back, and scopes error items to current run", async () => {
    let releaseRead!: () => void;
    let status = "waiting";
    let runId = "run-2";
    let pendingRequestCount = 1;
    let items: Awaited<ReturnType<T3ReadOnlyInspector["readThreadActivity"]>>["items"] = [
      { itemId: "old-failed", type: "approval_request", status: "failed", runId: "run-1" },
      { itemId: "cur-cancelled", type: "approval_request", status: "cancelled", runId: "run-2" },
    ];
    let holdFirst = true;
    const emitted: T3WatchEvent[] = [];
    const watcher = new T3ThreadWatcher({
      inspector: {
        listThreads: async () => ({ threads: [] }),
        readThreadActivity: async (threadId) => {
          if (holdFirst) {
            holdFirst = false;
            await new Promise<void>((resolve) => {
              releaseRead = resolve;
            });
          }
          return {
            thread: {
              threadId,
              title: "careful thread",
              status,
              latestRunId: runId,
              pendingRequestCount,
            },
            items,
          };
        },
        listPendingQuestions: async () => ({
          requestIds: pendingRequestCount > 0 ? ["q-live"] : [],
        }),
        readPendingQuestion: async () => ({ prompt: "Pick a target branch?" }),
      },
      onEvent: (ev) => emitted.push(ev),
    });

    // 1. unwatch() while readThreadActivity is in flight suppresses any emission.
    watcher.watch("t-drop");
    const inflight = watcher.pollOnce();
    watcher.unwatch("t-drop");
    releaseRead();
    expect(await inflight).toEqual([]);
    expect(emitted).toHaveLength(0);

    // 2. Prior failed/cancelled approvals do NOT mask a live structured question.
    watcher.watch("t-live");
    const qEvents = await watcher.pollOnce();
    expect(qEvents.map((e) => e.kind)).toEqual(["waiting_question"]);

    // 3. Transition from waiting -> idle emits completed.
    pendingRequestCount = 0;
    status = "idle";
    const doneEvents = await watcher.pollOnce();
    expect(doneEvents.map((e) => e.kind)).toEqual(["completed"]);

    // 4. Transition to rolled_back emits failed and ignores stale run-1 error text.
    runId = "run-3";
    status = "rolled_back";
    items = [
      { itemId: "err-old", type: "error", text: "Stale run-1 error", runId: "run-1" },
      { itemId: "err-cur", type: "error", text: "Patch conflict on main", runId: "run-3" },
    ];
    const failEvents = await watcher.pollOnce();
    expect(failEvents).toHaveLength(1);
    expect(failEvents[0]?.kind).toBe("failed");
    expect(failEvents[0]?.summary).toContain("Patch conflict on main");
    expect(failEvents[0]?.summary).not.toContain("Stale run-1 error");
  });
});
